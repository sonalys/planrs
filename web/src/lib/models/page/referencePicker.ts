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
  selectable?: boolean
  disabled?: boolean
  disabledReason?: string
  current?: boolean
}

export interface ReferenceTableCell {
  columnId: string
  key: string
  value: string
  selectable?: boolean
  disabled?: boolean
  disabledReason?: string
}

export interface ReferenceTableRow {
  id: string
  index: number
  cells: ReferenceTableCell[]
  label?: string
  selectable?: boolean
  disabled?: boolean
  disabledReason?: string
  current?: boolean
}

export interface ReferenceTableOption {
  id: string
  name: string
  columns: ReferenceTableColumn[]
  rows: ReferenceTableRow[]
  insertAt?: number
  wholeTableSelectable?: boolean
  wholeTableLabel?: string
  wholeTableType?: string
  wholeTableCurrent?: boolean
  wholeTableDisabled?: boolean
  wholeTableDisabledReason?: string
}

export interface ReferenceTableCellPosition {
  row: number
  col: number
}

export interface TableNavigationOptions {
  allowColumnHeaders?: boolean
  allowRowHeaders?: boolean
}

export type ReferencePickerPrefixIcon =
  | 'plus'
  | 'value'
  | 'bell'
  | 'plugin'
  | 'trigger'
  | 'clock'
  | 'set'
  | 'append'
  | 'text'
  | 'page'
  | 'table'
  | 'checklist'
  | 'task'
  | 'property'

export interface ReferencePickerPrefixItem {
  id: string
  title: string
  subtitle?: string
  badge?: string
  badgeTitle?: string
  icon?: ReferencePickerPrefixIcon
  accentColor?: string
  accentBg?: string
  disabled?: boolean
  disabledReason?: string
  searchText?: string
  titleAttr?: string
}

export interface ReferencePickerPrefixGroup {
  key: string
  label: string
  items: readonly ReferencePickerPrefixItem[]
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
  key?: string
  disabled?: boolean
  disabledReason?: string
  searchText?: string
  parentKey?: string
  fullName?: string
}

export interface ReferencePickerRowsOptions {
  allowViewBlocks?: boolean
  currentDocumentId?: string | null
  includeEmptyTables?: boolean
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
  options: { includeEmptyRows?: boolean } = {},
): ReferenceTableOption[] {
  if (!details) return []
  if (details.tables !== undefined) {
    return details.tables.filter((table) =>
      options.includeEmptyRows
        ? table.columns.length > 0 || Boolean(table.wholeTableSelectable)
        : table.columns.length > 0 && table.rows.length > 0,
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
  const matchingRows = table.rows.filter(
    (row) =>
      row.cells.some((cell) => fuzzyScore(trimmed, cell.value) !== null) ||
      (row.label ? fuzzyScore(trimmed, row.label) !== null : false),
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
    columns: [],
    rows: [],
  }
}

function tableHasSelectableColumns(
  table: ReferenceTableOption,
  options?: TableNavigationOptions,
): boolean {
  return Boolean(
    options?.allowColumnHeaders &&
      table.columns.some((column) => column.selectable),
  )
}

function tableHasSelectableRows(
  table: ReferenceTableOption,
  options?: TableNavigationOptions,
): boolean {
  return Boolean(
    options?.allowRowHeaders && table.rows.some((row) => row.selectable),
  )
}

export function initialTableCellPosition(
  table: ReferenceTableOption,
  options: TableNavigationOptions = {},
): ReferenceTableCellPosition {
  for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
    const row = table.rows[rowIndex]
    if (!row) continue
    for (let colIndex = 0; colIndex < table.columns.length; colIndex += 1) {
      const column = table.columns[colIndex]
      if (!column) continue
      const cell = row.cells.find((entry) => entry.columnId === column.id)
      if (cell && cell.selectable !== false && !cell.disabled) {
        return { row: rowIndex, col: colIndex }
      }
    }
  }
  if (tableHasSelectableColumns(table, options)) {
    const colIndex = table.columns.findIndex(
      (column) => column.selectable && !column.disabled,
    )
    if (colIndex >= 0) return { row: -1, col: colIndex }
  }
  if (tableHasSelectableRows(table, options)) {
    const rowIndex = table.rows.findIndex(
      (row) => row.selectable && !row.disabled,
    )
    if (rowIndex >= 0) return { row: rowIndex, col: -1 }
  }
  if (table.rows.length > 0 && table.columns.length > 0) {
    return { row: 0, col: 0 }
  }
  if (tableHasSelectableColumns(table, options) && table.columns.length > 0) {
    const firstSelectableCol = table.columns.findIndex(
      (column) => column.selectable,
    )
    return { row: -1, col: Math.max(firstSelectableCol, 0) }
  }
  return { row: 0, col: 0 }
}

export function clampTableCellPosition(
  table: ReferenceTableOption,
  position: ReferenceTableCellPosition,
  options: TableNavigationOptions = {},
): ReferenceTableCellPosition {
  const canSelectCols = tableHasSelectableColumns(table, options)
  const canSelectRows = tableHasSelectableRows(table, options)
  if (table.columns.length === 0) {
    return { row: 0, col: 0 }
  }
  if (table.rows.length === 0) {
    if (!canSelectCols) return { row: 0, col: 0 }
    const clampedCol = Math.max(
      0,
      Math.min(position.col, table.columns.length - 1),
    )
    if (table.columns[clampedCol]?.selectable) {
      return { row: -1, col: clampedCol }
    }
    let bestCol = -1
    let bestDist = Number.POSITIVE_INFINITY
    for (let i = 0; i < table.columns.length; i += 1) {
      if (!table.columns[i]?.selectable) continue
      const dist = Math.abs(i - clampedCol)
      if (dist < bestDist) {
        bestDist = dist
        bestCol = i
      }
    }
    return { row: -1, col: Math.max(bestCol, 0) }
  }
  const minRow = canSelectCols ? -1 : 0
  const minCol = canSelectRows ? -1 : 0
  let row = Math.max(minRow, Math.min(position.row, table.rows.length - 1))
  let col = Math.max(minCol, Math.min(position.col, table.columns.length - 1))
  if (row === -1 && col === -1) {
    col = 0
  }
  if (row === -1 && !table.columns[col]?.selectable) {
    row = 0
  }
  if (col === -1 && !table.rows[row]?.selectable) {
    col = 0
  }
  return { row, col }
}

export function stepTableCellNavigation(
  table: ReferenceTableOption,
  position: ReferenceTableCellPosition,
  key: string,
  options: TableNavigationOptions = {},
): ReferenceTableCellPosition | null {
  const canSelectCols = tableHasSelectableColumns(table, options)
  const canSelectRows = tableHasSelectableRows(table, options)
  if (table.columns.length === 0) return null
  if (table.rows.length === 0 && !canSelectCols) return null
  const current = clampTableCellPosition(table, position, options)
  const maxRow = table.rows.length - 1
  const maxCol = table.columns.length - 1
  const minColForRow =
    current.row >= 0 && canSelectRows && table.rows[current.row]?.selectable
      ? -1
      : 0
  const minRowForCol =
    current.col >= 0 && canSelectCols && table.columns[current.col]?.selectable
      ? -1
      : 0
  switch (key) {
    case 'ArrowDown': {
      if (table.rows.length === 0) return current
      if (current.row === -1) return { row: 0, col: current.col }
      const nextRow = Math.min(current.row + 1, maxRow)
      if (current.col === -1 && !table.rows[nextRow]?.selectable) {
        return { row: nextRow, col: 0 }
      }
      return { row: nextRow, col: current.col }
    }
    case 'ArrowUp': {
      if (current.row === -1) return current
      if (current.row === 0) {
        return current.col >= 0 && minRowForCol === -1
          ? { row: -1, col: current.col }
          : current
      }
      const nextRow = current.row - 1
      if (current.col === -1 && !table.rows[nextRow]?.selectable) {
        return { row: nextRow, col: 0 }
      }
      return { row: nextRow, col: current.col }
    }
    case 'ArrowRight': {
      if (current.row === -1) {
        for (let c = current.col + 1; c <= maxCol; c += 1) {
          if (table.columns[c]?.selectable) return { row: -1, col: c }
        }
        return current
      }
      return { row: current.row, col: Math.min(current.col + 1, maxCol) }
    }
    case 'ArrowLeft': {
      if (current.row === -1) {
        for (let c = current.col - 1; c >= 0; c -= 1) {
          if (table.columns[c]?.selectable) return { row: -1, col: c }
        }
        return current
      }
      return { row: current.row, col: Math.max(current.col - 1, minColForRow) }
    }
    case 'Home': {
      if (current.row === -1) {
        const firstCol = table.columns.findIndex((c) => c.selectable)
        return { row: -1, col: Math.max(firstCol, 0) }
      }
      return { row: current.row, col: minColForRow }
    }
    case 'End': {
      if (current.row === -1) {
        for (let c = maxCol; c >= 0; c -= 1) {
          if (table.columns[c]?.selectable) return { row: -1, col: c }
        }
        return current
      }
      return { row: current.row, col: maxCol }
    }
    default:
      return null
  }
}

export function filterReferencePickerPrefixGroups(
  groups: readonly ReferencePickerPrefixGroup[],
  query: string,
): ReferencePickerPrefixGroup[] {
  const trimmed = query.trim()
  if (trimmed === '') {
    return groups.filter((group) => group.items.length > 0)
  }
  const out: ReferencePickerPrefixGroup[] = []
  for (const group of groups) {
    const scored: Array<{
      item: ReferencePickerPrefixItem
      score: number
      index: number
    }> = []
    for (let index = 0; index < group.items.length; index += 1) {
      const item = group.items[index]
      if (!item) continue
      const primary = [item.title, item.subtitle].filter(Boolean).join(' ')
      const extra = [item.badge, item.searchText, group.label]
        .filter(Boolean)
        .join(' ')
      const score = fuzzyScore(trimmed, primary, extra)
      if (score === null) continue
      scored.push({ item, score, index })
    }
    if (scored.length === 0) continue
    scored.sort((a, b) => b.score - a.score || a.index - b.index)
    out.push({
      key: group.key,
      label: group.label,
      items: scored.map((entry) => entry.item),
    })
  }
  return out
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
    if (row.searchText) extraParts.push(row.searchText)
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
  const tables = referencePickerTables(details, {
    includeEmptyRows: options.includeEmptyTables,
  })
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
