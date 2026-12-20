import {
  referencePickerRowTypes,
  type ReferencePickerRow,
  type ReferenceTableCell,
  type ReferenceTableColumn,
  type ReferenceTableOption,
  type ReferenceTableRow,
} from '@/lib/models/page/referencePicker'
import {
  type AutomationHandle,
  handleType,
  type PageVariable,
  typeLabel,
} from './automations'
import type { ExpressionValue, ExpressionValues } from './expressionValues'
import {
  compactTypeLabel,
  type DataPill,
  dslTypeOfExpressionValue,
  exprValueDisplayName,
  type FlowGraph,
  type ValueRef,
  valueRefToRuleTarget,
} from './flowGraph'

export type AutomationReferenceMatch =
  | { kind: 'row'; rowKey: string }
  | { kind: 'whole_table'; tableId: string }
  | { kind: 'column'; tableId: string; colIndex: number }
  | { kind: 'row_header'; tableId: string; rowIndex: number }
  | { kind: 'cell'; tableId: string; rowIndex: number; colIndex: number }

export interface AutomationReferenceModel<TValue> {
  rows: ReferencePickerRow[]
  tables: ReferenceTableOption[]
  availableTypes: string[]
  rowValues: ReadonlyMap<string, TValue>
  wholeTableValues: ReadonlyMap<string, TValue>
  columnValues: ReadonlyMap<string, TValue>
  rowHeaderValues: ReadonlyMap<string, TValue>
  cellValues: ReadonlyMap<string, TValue>
  initialMatch: AutomationReferenceMatch | null
}

export interface WritablePageTarget {
  key: string
  ref: ValueRef
  label: string
  canSet: boolean
  canAppend: boolean
  parentPath: string
}

interface TableColumnDraft<TValue> {
  id: string
  name: string
  type: string
  selectable: boolean
  disabled: boolean
  disabledReason?: string
  current: boolean
  value?: TValue
}

interface TableCellDraft<TValue> {
  columnId: string
  key: string
  value: string
  selectable: boolean
  disabled: boolean
  disabledReason?: string
  current: boolean
  payload?: TValue
}

interface TableRowDraft<TValue> {
  id: string
  index: number
  label: string
  selectable: boolean
  disabled: boolean
  disabledReason?: string
  current: boolean
  payload?: TValue
  cells: Map<string, TableCellDraft<TValue>>
}

interface TableDraft<TValue> {
  id: string
  name: string
  columns: TableColumnDraft<TValue>[]
  columnById: Map<string, TableColumnDraft<TValue>>
  rows: TableRowDraft<TValue>[]
  rowById: Map<string, TableRowDraft<TValue>>
  wholeTableSelectable: boolean
  wholeTableLabel?: string
  wholeTableType?: string
  wholeTableCurrent: boolean
  wholeTableDisabled: boolean
  wholeTableDisabledReason?: string
  wholeTablePayload?: TValue
}

function stripPrefix(value: string, prefix: string): string {
  return value.startsWith(prefix) ? value.slice(prefix.length).trim() : value
}

function parseRowNumber(label: string | undefined, fallback: number): number {
  if (!label) return fallback
  const match = /\bRow\s+(\d+)\b/i.exec(label)
  if (!match) return fallback
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function rowCountLabel(count: number): string {
  return count === 1 ? '1 row' : `${count} rows`
}

function tableColumnSummary(columns: readonly ReferenceTableColumn[]): string {
  const names = columns.map((column) => column.name.trim() || 'Column')
  if (names.length === 0) return 'Table'
  if (names.length <= 3) return names.join(', ')
  return `${names.slice(0, 3).join(', ')}, +${names.length - 3}`
}

function firstSlotTarget(
  fields: Record<string, { block?: string; document?: string }>,
): string | null {
  for (const slot of Object.values(fields)) {
    if (slot.block) return slot.block
    if (slot.document) return slot.document
  }
  return null
}

function variableTypeBadge(handle: AutomationHandle): string {
  const kind = handle.source?.kind
  if (kind === 'table') return 'table'
  if (kind === 'checklist') return 'checklist'
  if (kind === 'entry') {
    return handle.kind === 'property' ? (handle.type ?? 'property') : 'entry'
  }
  if (kind === 'comments') return 'comments'
  if (kind === 'poll') return 'poll'
  if (kind === 'recurring' || kind === 'recurring_task') return 'task'
  if (handle.kind === 'property') {
    return handle.type ?? 'property'
  }
  if (handle.kind === 'list') return 'list'
  return 'object'
}

function isNestedTableCellVariable(variable: PageVariable): boolean {
  return (
    variable.handle.kind === 'property' &&
    variable.handle.source?.kind === 'cell' &&
    Boolean(variable.handle.path && variable.handle.path.length > 0)
  )
}

function isTableVariable(variable: PageVariable): boolean {
  return (
    variable.handle.kind === 'list' &&
    variable.handle.source?.kind === 'table'
  )
}

function isTableRowVariable(variable: PageVariable): boolean {
  return (
    variable.handle.kind === 'object' &&
    variable.handle.source?.kind === 'row'
  )
}

function isTableCellVariable(variable: PageVariable): boolean {
  return (
    variable.handle.kind === 'property' &&
    variable.handle.source?.kind === 'cell' &&
    !isNestedTableCellVariable(variable)
  )
}

function tableIdForVariable(variable: PageVariable): string {
  if (variable.handle.kind === 'list') return variable.handle.block
  if (variable.handle.source?.block) return variable.handle.source.block
  if (variable.place?.block) return variable.place.block
  const root = variable.path[0] ?? variable.name
  return `table:${stripPrefix(root, 'Table: ') || root}`
}

function tableNameForVariable(variable: PageVariable): string {
  if (variable.handle.source?.kind === 'table' && variable.handle.source.label) {
    return variable.handle.source.label.trim()
  }
  const root = variable.path[0] ?? variable.name
  return stripPrefix(root, 'Table: ') || 'Table'
}

function ensureTableDraft<TValue>(
  tables: TableDraft<TValue>[],
  byId: Map<string, TableDraft<TValue>>,
  id: string,
  name: string,
): TableDraft<TValue> {
  const existing = byId.get(id)
  if (existing) {
    if (existing.name === 'Table' && name && name !== 'Table') {
      existing.name = name
    }
    return existing
  }
  const draft: TableDraft<TValue> = {
    id,
    name: name || 'Table',
    columns: [],
    columnById: new Map(),
    rows: [],
    rowById: new Map(),
    wholeTableSelectable: false,
    wholeTableCurrent: false,
    wholeTableDisabled: false,
  }
  tables.push(draft)
  byId.set(id, draft)
  return draft
}

function ensureColumnDraft<TValue>(
  table: TableDraft<TValue>,
  id: string,
  name: string,
  type: string,
): TableColumnDraft<TValue> {
  const existing = table.columnById.get(id)
  if (existing) {
    if (existing.name === 'Column' && name) existing.name = name
    if (!existing.type && type) existing.type = type
    return existing
  }
  const draft: TableColumnDraft<TValue> = {
    id,
    name: name || 'Column',
    type,
    selectable: false,
    disabled: false,
    current: false,
  }
  table.columns.push(draft)
  table.columnById.set(id, draft)
  return draft
}

function ensureRowDraft<TValue>(
  table: TableDraft<TValue>,
  id: string,
  index: number,
  label: string,
): TableRowDraft<TValue> {
  const existing = table.rowById.get(id)
  if (existing) {
    if (!existing.label && label) existing.label = label
    return existing
  }
  const draft: TableRowDraft<TValue> = {
    id,
    index,
    label,
    selectable: false,
    disabled: false,
    current: false,
    cells: new Map(),
  }
  table.rows.push(draft)
  table.rowById.set(id, draft)
  return draft
}

function finalizeTables<TValue>(
  drafts: readonly TableDraft<TValue>[],
  options: {
    includeDisabledTable?: boolean
    tableDisabledReason?: string | null
    defaultCellDisabledReason?: string
  } = {},
): {
  tables: ReferenceTableOption[]
  tableRows: ReferencePickerRow[]
  wholeTableValues: Map<string, TValue>
  columnValues: Map<string, TValue>
  rowHeaderValues: Map<string, TValue>
  cellValues: Map<string, TValue>
  match: AutomationReferenceMatch | null
} {
  const tables: ReferenceTableOption[] = []
  const wholeTableValues = new Map<string, TValue>()
  const columnValues = new Map<string, TValue>()
  const rowHeaderValues = new Map<string, TValue>()
  const cellValues = new Map<string, TValue>()
  let match: AutomationReferenceMatch | null = null

  const activeDrafts = drafts.filter((draft) => {
    const hasEnabled =
      (draft.wholeTableSelectable && !draft.wholeTableDisabled) ||
      draft.columns.some((col) => col.selectable && !col.disabled) ||
      draft.rows.some((row) => row.selectable && !row.disabled) ||
      draft.rows.some((row) =>
        [...row.cells.values()].some(
          (cell) => cell.selectable && !cell.disabled,
        ),
      )
    if (hasEnabled) return true
    if (!options.includeDisabledTable) return false
    return (
      draft.wholeTableSelectable ||
      draft.columns.some((col) => col.selectable) ||
      draft.rows.some((row) => row.selectable) ||
      draft.rows.some((row) =>
        [...row.cells.values()].some((cell) => cell.selectable),
      )
    )
  })

  const nameCounts = new Map<string, number>()
  for (const draft of activeDrafts) {
    const base = draft.name.trim() || 'Table'
    nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1)
  }

  const tableRows: ReferencePickerRow[] = []

  for (const draft of activeDrafts) {
    const sortedRows = draft.rows.toSorted((a, b) => a.index - b.index)
    const columns: ReferenceTableColumn[] = draft.columns.map((col, colIdx) => {
      if (col.current && !match) {
        match = { kind: 'column', tableId: draft.id, colIndex: colIdx }
      }
      if (col.value !== undefined) {
        columnValues.set(`${draft.id}:${col.id}`, col.value)
      }
      return {
        id: col.id,
        name: col.name,
        type: col.type || undefined,
        selectable: col.selectable,
        disabled: col.disabled || undefined,
        disabledReason: col.disabledReason,
        current: col.current || undefined,
      }
    })

    const rows: ReferenceTableRow[] = sortedRows.map((row, rowIdx) => {
      if (row.current && !match) {
        match = { kind: 'row_header', tableId: draft.id, rowIndex: rowIdx }
      }
      if (row.payload !== undefined) {
        rowHeaderValues.set(`${draft.id}:${row.id}`, row.payload)
      }
      const cells: ReferenceTableCell[] = draft.columns.map((col, colIdx) => {
        const cell = row.cells.get(col.id)
        const key = `${draft.id}:${row.id}:${col.id}`
        if (cell?.current && !match) {
          match = {
            kind: 'cell',
            tableId: draft.id,
            rowIndex: rowIdx,
            colIndex: colIdx,
          }
        }
        if (cell?.payload !== undefined) {
          cellValues.set(key, cell.payload)
        }
        if (cell) {
          return {
            columnId: col.id,
            key,
            value: cell.value,
            selectable: cell.selectable,
            disabled: cell.disabled || undefined,
            disabledReason: cell.disabledReason,
          }
        }
        return {
          columnId: col.id,
          key,
          value: '',
          selectable: false,
          disabled: true,
          disabledReason: options.defaultCellDisabledReason,
        }
      })
      return {
        id: row.id,
        index: row.index,
        label: row.label || undefined,
        selectable: row.selectable,
        disabled: row.disabled || undefined,
        disabledReason: row.disabledReason,
        current: row.current || undefined,
        cells,
      }
    })

    if (draft.wholeTableCurrent && !match) {
      match = { kind: 'whole_table', tableId: draft.id }
    }
    if (draft.wholeTablePayload !== undefined) {
      wholeTableValues.set(draft.id, draft.wholeTablePayload)
    }

    const baseName = draft.name.trim() || 'Table'
    const displayName =
      (nameCounts.get(baseName) ?? 0) > 1
        ? `${baseName} · ${tableColumnSummary(columns)}`
        : baseName

    const tableOption: ReferenceTableOption = {
      id: draft.id,
      name: displayName,
      columns,
      rows,
      wholeTableSelectable: draft.wholeTableSelectable,
      wholeTableLabel: draft.wholeTableLabel,
      wholeTableType: draft.wholeTableType,
      wholeTableCurrent: draft.wholeTableCurrent || undefined,
      wholeTableDisabled: draft.wholeTableDisabled || undefined,
      wholeTableDisabledReason: draft.wholeTableDisabledReason,
    }
    tables.push(tableOption)

    tableRows.push({
      key: `table:${draft.id}`,
      type: 'table',
      name: displayName,
      value: rowCountLabel(rows.length),
      section: null,
      property: null,
      tableId: draft.id,
      depth: 0,
      disabled: Boolean(options.tableDisabledReason) || undefined,
      disabledReason: options.tableDisabledReason ?? undefined,
      searchText: `Table: ${baseName} #${baseName}`,
    })
  }

  return {
    tables,
    tableRows,
    wholeTableValues,
    columnValues,
    rowHeaderValues,
    cellValues,
    match,
  }
}

function variableRowLabel(
  variable: PageVariable,
  presentParents: ReadonlyMap<string, string>,
): { name: string; depth: number; parentKey?: string; fullName?: string } {
  const { path, name, handle } = variable
  const kind = handle.source?.kind
  if (path[0] === 'Properties') {
    const parentPath = path.length > 1 ? path.join('\0') : null
    const fullName =
      handle.source?.label || [...path.slice(1), name].join(' › ')
    const parentKey = parentPath ? presentParents.get(parentPath) : undefined
    if (!parentPath || parentKey !== undefined) {
      return {
        name,
        depth: Math.max(0, path.length - 1),
        parentKey,
        fullName: parentKey !== undefined ? fullName : undefined,
      }
    }
    return {
      name: fullName,
      depth: 0,
    }
  }
  if (kind === 'checklist') {
    return { name: handle.source?.label || stripPrefix(name, 'Checklist: '), depth: 0 }
  }
  if (kind === 'comments') {
    return { name: handle.source?.label || stripPrefix(name, 'Comments: '), depth: 0 }
  }
  if (kind === 'poll') {
    return { name: handle.source?.label || stripPrefix(name, 'Poll: '), depth: 0 }
  }
  if (kind === 'recurring') {
    return {
      name: handle.source?.label || stripPrefix(name, 'Recurring tasks: '),
      depth: 0,
    }
  }
  if (kind === 'entry') {
    const parentPath = path.join('\0')
    const fullName = handle.source?.label || name
    const parentKey = presentParents.get(parentPath)
    if (handle.kind === 'object') {
      return parentKey !== undefined
        ? { name, depth: 1, parentKey, fullName }
        : { name: fullName, depth: 0 }
    }
    const entryName = path.at(-1)
    if (parentKey !== undefined) {
      return {
        name: entryName ? `${entryName} › ${name}` : name,
        depth: 2,
        parentKey,
        fullName,
      }
    }
    const blockPath = path.slice(0, 1).join('\0')
    const blockKey = presentParents.get(blockPath)
    if (blockKey !== undefined) {
      return {
        name: entryName ? `${entryName} › ${name}` : name,
        depth: 1,
        parentKey: blockKey,
        fullName,
      }
    }
    return { name: fullName, depth: 0 }
  }
  if (kind === 'poll_field') {
    const parentPath = path.join('\0')
    const fullName = [...path, name].join(' › ') || handle.source?.label || name
    const parentKey = presentParents.get(parentPath)
    return parentKey !== undefined
      ? { name, depth: 1, parentKey, fullName }
      : { name: fullName, depth: 0 }
  }
  if (kind === 'recurring_task') {
    const parentPath = path.join('\0')
    const fullName = handle.source?.label || name
    const parentKey = presentParents.get(parentPath)
    return parentKey !== undefined
      ? { name, depth: 1, parentKey, fullName }
      : { name: fullName, depth: 0 }
  }
  if (kind === 'recurring_task_field') {
    const parentPath = path.join('\0')
    const taskName = path.at(-1)
    const fullName =
      handle.source?.label || (taskName ? `${taskName} › ${name}` : name)
    const parentKey = presentParents.get(parentPath)
    if (parentKey !== undefined) {
      return { name, depth: 2, parentKey, fullName }
    }
    return {
      name: fullName,
      depth: 0,
    }
  }
  return { name: handle.source?.label || name, depth: 0 }
}

function variableRowValue(variable: PageVariable): string {
  if (variable.value !== undefined) return variable.value
  if (variable.preview !== undefined) return variable.preview
  return ''
}

function variableSearchText(variable: PageVariable): string {
  const parts = [
    variable.label,
    variable.name,
    `#${variable.name}`,
    ...variable.path,
    ...(variable.hints ?? []),
    variable.preview ?? '',
    variable.description,
    typeLabel(handleType(variable.handle)),
  ].filter(Boolean)
  return parts.join(' ')
}

function collectPresentParentKeys(
  entries: ReadonlyArray<{ variable: PageVariable; rowKey: string }>,
): Map<string, string> {
  const keys = new Map<string, string>()
  for (const { variable, rowKey } of entries) {
    const full = [...variable.path, variable.name]
    keys.set(full.join('\0'), rowKey)
  }
  return keys
}

export function buildVariablesReferenceModel(
  variables: readonly PageVariable[],
  currentKey: string | null = null,
): AutomationReferenceModel<PageVariable> {
  const tableDrafts: TableDraft<PageVariable>[] = []
  const tableById = new Map<string, TableDraft<PageVariable>>()
  const propertyVars: PageVariable[] = []
  const otherBlockVars: PageVariable[] = []

  for (const variable of variables) {
    if (isTableVariable(variable)) {
      const id = tableIdForVariable(variable)
      const name = tableNameForVariable(variable)
      const draft = ensureTableDraft(tableDrafts, tableById, id, name)
      if (variable.handle.kind === 'list') {
        const { fields, source } = variable.handle
        for (const [fieldKey, slot] of Object.entries(fields)) {
          const colId = source?.columns?.[fieldKey] ?? fieldKey
          const colName = source?.fields?.[fieldKey] ?? fieldKey
          ensureColumnDraft(draft, colId, colName, slot.type ?? 'string')
        }
      }
      draft.wholeTableSelectable = true
      draft.wholeTableLabel = `Use whole table · ${draft.name}`
      draft.wholeTableType = compactTypeLabel(handleType(variable.handle))
      draft.wholeTableCurrent = currentKey !== null && variable.key === currentKey
      draft.wholeTablePayload = variable
      continue
    }

    if (isTableRowVariable(variable)) {
      const tableId = tableIdForVariable(variable)
      const tableName = tableNameForVariable(variable)
      const draft = ensureTableDraft(tableDrafts, tableById, tableId, tableName)
      const rowId =
        variable.place?.row ??
        (variable.handle.kind === 'object'
          ? firstSlotTarget(variable.handle.fields)
          : null) ??
        variable.key
      const index = parseRowNumber(variable.name, draft.rows.length + 1)
      const row = ensureRowDraft(draft, rowId, index, variable.preview ?? '')
      row.selectable = true
      row.current = currentKey !== null && variable.key === currentKey
      row.payload = variable
      continue
    }

    if (isTableCellVariable(variable)) {
      const tableId = tableIdForVariable(variable)
      const tableName = tableNameForVariable(variable)
      const draft = ensureTableDraft(tableDrafts, tableById, tableId, tableName)
      const rowId =
        variable.place?.row ??
        (variable.handle.kind === 'property'
          ? (variable.handle.block ?? variable.handle.document)
          : null) ??
        `${tableId}:${variable.path[1] ?? variable.key}`
      const rowIndex = parseRowNumber(variable.path[1], draft.rows.length + 1)
      const row = ensureRowDraft(
        draft,
        rowId,
        rowIndex,
        variable.hints?.[1] ?? '',
      )
      const colId =
        variable.place?.column ??
        (variable.handle.kind === 'property' ? variable.handle.name : variable.name)
      const colType =
        variable.handle.kind === 'property'
          ? (variable.handle.type ?? 'string')
          : 'string'
      ensureColumnDraft(draft, colId, variable.name, colType)
      const cellKey = `${draft.id}:${row.id}:${colId}`
      row.cells.set(colId, {
        columnId: colId,
        key: cellKey,
        value: variable.value ?? '',
        selectable: true,
        disabled: false,
        current: currentKey !== null && variable.key === currentKey,
        payload: variable,
      })
      continue
    }

    if (variable.path[0] === 'Properties') {
      propertyVars.push(variable)
    } else {
      otherBlockVars.push(variable)
    }
  }

  const presentParents = collectPresentParentKeys(
    [...propertyVars, ...otherBlockVars].map((variable) => ({
      variable,
      rowKey: variable.key,
    })),
  )
  const finalized = finalizeTables(tableDrafts)
  const rowValues = new Map<string, PageVariable>()
  let initialMatch = finalized.match

  const buildRow = (variable: PageVariable): ReferencePickerRow => {
    const { name, depth, parentKey, fullName } = variableRowLabel(
      variable,
      presentParents,
    )
    const rowKey = variable.key
    rowValues.set(rowKey, variable)
    if (currentKey !== null && variable.key === currentKey && !initialMatch) {
      initialMatch = { kind: 'row', rowKey }
    }
    return {
      key: rowKey,
      type: variableTypeBadge(variable.handle),
      name,
      value: variableRowValue(variable),
      section: rowKey,
      property: null,
      depth,
      parentKey,
      fullName,
      searchText: variableSearchText(variable),
    }
  }

  const rows: ReferencePickerRow[] = [
    ...propertyVars.map(buildRow),
    ...finalized.tableRows,
    ...otherBlockVars.map(buildRow),
  ]

  return {
    rows,
    tables: finalized.tables,
    availableTypes: referencePickerRowTypes(rows),
    rowValues,
    wholeTableValues: finalized.wholeTableValues,
    columnValues: finalized.columnValues,
    rowHeaderValues: finalized.rowHeaderValues,
    cellValues: finalized.cellValues,
    initialMatch,
  }
}

function seedTablesFromExpressionValues<TValue>(
  values: ExpressionValues,
): {
  drafts: TableDraft<TValue>[]
  byId: Map<string, TableDraft<TValue>>
  variableByKey: Map<string, PageVariable>
  variableByAttrs: Map<string, PageVariable>
} {
  const drafts: TableDraft<TValue>[] = []
  const byId = new Map<string, TableDraft<TValue>>()
  const variableByKey = new Map<string, PageVariable>()
  const variableByAttrs = new Map<string, PageVariable>()

  for (const variable of values.variables) {
    variableByKey.set(variable.key, variable)
    if (isTableVariable(variable)) {
      const id = tableIdForVariable(variable)
      const draft = ensureTableDraft(
        drafts,
        byId,
        id,
        tableNameForVariable(variable),
      )
      if (variable.handle.kind === 'list') {
        const { fields, source } = variable.handle
        for (const [fieldKey, slot] of Object.entries(fields)) {
          const colId = source?.columns?.[fieldKey] ?? fieldKey
          const colName = source?.fields?.[fieldKey] ?? fieldKey
          ensureColumnDraft(draft, colId, colName, slot.type ?? 'string')
        }
      }
    } else if (isTableRowVariable(variable)) {
      const id = tableIdForVariable(variable)
      const draft = ensureTableDraft(
        drafts,
        byId,
        id,
        tableNameForVariable(variable),
      )
      const rowId =
        variable.place?.row ??
        (variable.handle.kind === 'object'
          ? firstSlotTarget(variable.handle.fields)
          : null) ??
        variable.key
      ensureRowDraft(
        draft,
        rowId,
        parseRowNumber(variable.name, draft.rows.length + 1),
        variable.preview ?? '',
      )
    } else if (isTableCellVariable(variable)) {
      const id = tableIdForVariable(variable)
      const draft = ensureTableDraft(
        drafts,
        byId,
        id,
        tableNameForVariable(variable),
      )
      const rowId =
        variable.place?.row ??
        (variable.handle.kind === 'property'
          ? (variable.handle.block ?? variable.handle.document)
          : null) ??
        `${id}:${variable.path[1] ?? variable.key}`
      const row = ensureRowDraft(
        draft,
        rowId,
        parseRowNumber(variable.path[1], draft.rows.length + 1),
        variable.hints?.[1] ?? '',
      )
      const colId =
        variable.place?.column ??
        (variable.handle.kind === 'property' ? variable.handle.name : variable.name)
      const colType =
        variable.handle.kind === 'property'
          ? (variable.handle.type ?? 'string')
          : 'string'
      ensureColumnDraft(draft, colId, variable.name, colType)
      row.cells.set(colId, {
        columnId: colId,
        key: `${draft.id}:${row.id}:${colId}`,
        value: variable.value ?? '',
        selectable: false,
        disabled: true,
        disabledReason: 'Incompatible with this port',
        current: false,
      })
    }
  }

  for (const entry of values.values) {
    if (entry.node !== 'value') continue
    if (entry.key) {
      const matched = variableByKey.get(entry.key)
      if (matched) variableByAttrs.set(attrsKey(entry.attrs), matched)
    }
    if (entry.type === 'table' && entry.attrs.block) {
      ensureTableDraft(
        drafts,
        byId,
        entry.attrs.block,
        stripPrefix(entry.name, 'Table: '),
      )
    } else if (entry.attrs.block && entry.attrs.row && !entry.attrs.column) {
      const draft = ensureTableDraft(
        drafts,
        byId,
        entry.attrs.block,
        stripPrefix(entry.path[0] ?? 'Table', 'Table: '),
      )
      const matched = entry.key ? variableByKey.get(entry.key) : undefined
      ensureRowDraft(
        draft,
        entry.attrs.row,
        parseRowNumber(entry.name, draft.rows.length + 1),
        matched?.preview ?? '',
      )
    } else if (entry.attrs.block && entry.attrs.row && entry.attrs.column) {
      const draft = ensureTableDraft(
        drafts,
        byId,
        entry.attrs.block,
        stripPrefix(entry.path[0] ?? 'Table', 'Table: '),
      )
      const matched = entry.key ? variableByKey.get(entry.key) : undefined
      const row = ensureRowDraft(
        draft,
        entry.attrs.row,
        parseRowNumber(entry.path[1], draft.rows.length + 1),
        matched?.hints?.[1] ?? '',
      )
      ensureColumnDraft(draft, entry.attrs.column, entry.name, entry.type)
      if (!row.cells.has(entry.attrs.column)) {
        row.cells.set(entry.attrs.column, {
          columnId: entry.attrs.column,
          key: `${draft.id}:${row.id}:${entry.attrs.column}`,
          value: matched?.value ?? '',
          selectable: false,
          disabled: true,
          disabledReason: 'Incompatible with this port',
          current: false,
        })
      }
    }
  }

  for (const col of values.columns) {
    if (!col.table || !col.attrs.id) continue
    const draft = ensureTableDraft(
      drafts,
      byId,
      col.table,
      stripPrefix(col.path[0] ?? 'Table', 'Table: '),
    )
    ensureColumnDraft(draft, col.attrs.id, col.name, col.type)
  }

  return { drafts, byId, variableByKey, variableByAttrs }
}

function attrsKey(attrs: Readonly<Record<string, string>>): string {
  return Object.entries(attrs)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

export function buildDataPillsReferenceModel(
  values: ExpressionValues,
  pagePills: readonly DataPill[],
): AutomationReferenceModel<DataPill> {
  const { drafts, byId, variableByKey, variableByAttrs } =
    seedTablesFromExpressionValues<DataPill>(values)
  const nonTablePills: Array<{ pill: DataPill; variable?: PageVariable }> = []

  for (const pill of pagePills) {
    if (pill.ref.kind !== 'page_value') {
      nonTablePills.push({ pill })
      continue
    }
    const attrs = pill.ref.attrs
    const tableId = attrs.block
    const table = tableId ? byId.get(tableId) : undefined

    if (table && pill.ref.column) {
      const col = ensureColumnDraft(
        table,
        pill.ref.column,
        pill.label.split('.#').at(-1) ?? pill.label,
        compactTypeLabel(pill.type),
      )
      col.selectable = true
      col.disabled = false
      col.disabledReason = undefined
      col.value = pill
      continue
    }

    if (table && !attrs.row && !attrs.column && !attrs.field) {
      table.wholeTableSelectable = true
      table.wholeTableLabel = `Use whole table · ${table.name}`
      table.wholeTableType = compactTypeLabel(pill.type)
      table.wholeTableDisabled = false
      table.wholeTablePayload = pill
      continue
    }

    if (table && attrs.row && !attrs.column) {
      const variable =
        (pill.variableKey ? variableByKey.get(pill.variableKey) : undefined) ??
        variableByAttrs.get(attrsKey(attrs))
      const row = ensureRowDraft(
        table,
        attrs.row,
        parseRowNumber(variable?.name ?? pill.label, table.rows.length + 1),
        variable?.preview ?? '',
      )
      row.selectable = true
      row.disabled = false
      row.disabledReason = undefined
      row.payload = pill
      continue
    }

    if (table && attrs.row && attrs.column) {
      const variable =
        (pill.variableKey ? variableByKey.get(pill.variableKey) : undefined) ??
        variableByAttrs.get(attrsKey(attrs))
      const row = ensureRowDraft(
        table,
        attrs.row,
        parseRowNumber(variable?.path[1], table.rows.length + 1),
        variable?.hints?.[1] ?? '',
      )
      ensureColumnDraft(
        table,
        attrs.column,
        variable?.name ?? stripPrefix(pill.label, '#'),
        compactTypeLabel(pill.type),
      )
      const cellKey = `${table.id}:${row.id}:${attrs.column}`
      row.cells.set(attrs.column, {
        columnId: attrs.column,
        key: cellKey,
        value: variable?.value ?? '',
        selectable: true,
        disabled: false,
        current: false,
        payload: pill,
      })
      continue
    }

    const variable =
      (pill.variableKey ? variableByKey.get(pill.variableKey) : undefined) ??
      variableByAttrs.get(attrsKey(attrs))
    nonTablePills.push({ pill, variable })
  }

  for (const draft of drafts) {
    const anyColSelectable = draft.columns.some((col) => col.selectable)
    if (anyColSelectable) {
      for (const col of draft.columns) {
        if (!col.selectable) {
          col.selectable = true
          col.disabled = true
          col.disabledReason = 'Incompatible type'
        }
      }
    }
    const anyRowSelectable = draft.rows.some((row) => row.selectable)
    if (anyRowSelectable) {
      for (const row of draft.rows) {
        if (!row.selectable) {
          row.selectable = true
          row.disabled = true
          row.disabledReason = 'Incompatible type'
        }
      }
    }
  }

  const finalized = finalizeTables(drafts, {
    defaultCellDisabledReason: 'Incompatible with this port',
  })

  const presentParents = collectPresentParentKeys(
    nonTablePills.flatMap((entry) =>
      entry.variable
        ? [{ variable: entry.variable, rowKey: entry.pill.id }]
        : [],
    ),
  )

  const rowValues = new Map<string, DataPill>()
  const propertyRows: ReferencePickerRow[] = []
  const otherRows: ReferencePickerRow[] = []

  for (const { pill, variable } of nonTablePills) {
    const rowKey = pill.id
    rowValues.set(rowKey, pill)
    const { name, depth, parentKey, fullName } = variable
      ? variableRowLabel(variable, presentParents)
      : {
          name: stripPrefix(pill.label, '#'),
          depth: 0,
          parentKey: undefined,
          fullName: undefined,
        }
    const type = variable
      ? variableTypeBadge(variable.handle)
      : compactTypeLabel(pill.type)
    const value = variable ? variableRowValue(variable) : ''
    const row: ReferencePickerRow = {
      key: rowKey,
      type,
      name,
      value,
      section: rowKey,
      property: null,
      depth,
      parentKey,
      fullName,
      searchText: [
        pill.label,
        pill.detail,
        pill.typeLabel,
        compactTypeLabel(pill.type),
        variable ? variableSearchText(variable) : '',
      ]
        .filter(Boolean)
        .join(' '),
    }
    if (variable?.path[0] === 'Properties' || pill.detail === 'Properties') {
      propertyRows.push(row)
    } else {
      otherRows.push(row)
    }
  }

  const rows: ReferencePickerRow[] = [
    ...propertyRows,
    ...finalized.tableRows,
    ...otherRows,
  ]

  return {
    rows,
    tables: finalized.tables,
    availableTypes: referencePickerRowTypes(rows),
    rowValues,
    wholeTableValues: finalized.wholeTableValues,
    columnValues: finalized.columnValues,
    rowHeaderValues: finalized.rowHeaderValues,
    cellValues: finalized.cellValues,
    initialMatch: null,
  }
}

export function buildWritableValuesReferenceModel(
  values: ExpressionValues,
  mode: FlowGraph['mode'],
  disabledReason: string | null = null,
): AutomationReferenceModel<WritablePageTarget> {
  const { drafts, byId, variableByKey } =
    seedTablesFromExpressionValues<WritablePageTarget>(values)

  const writableNonTable: Array<{
    entry: ExpressionValue
    variable?: PageVariable
    target: WritablePageTarget
  }> = []

  for (const entry of values.values) {
    if (entry.node !== 'value') continue
    const ref: ValueRef = { kind: 'page_value', attrs: { ...entry.attrs } }
    const canSet = valueRefToRuleTarget(ref, 'set', values) !== null
    const canAppend =
      mode === 'rules' && valueRefToRuleTarget(ref, 'append', values) !== null
    if (!canSet && !canAppend) continue

    const variable = entry.key ? variableByKey.get(entry.key) : undefined
    const target: WritablePageTarget = {
      key: entry.key ?? attrsKey(entry.attrs),
      ref,
      label: exprValueDisplayName(entry),
      canSet,
      canAppend,
      parentPath: entry.path.join(' › '),
    }

    const tableId = entry.attrs.block
    const table = tableId ? byId.get(tableId) : undefined

    if (table && !entry.attrs.row && !entry.attrs.column && !entry.attrs.field) {
      table.wholeTableSelectable = true
      table.wholeTableLabel = canSet
        ? `Write whole table · ${table.name}`
        : `Add row to · ${table.name}`
      table.wholeTableType = canSet && canAppend ? 'set / append' : canSet ? 'set' : 'append'
      table.wholeTableDisabled = Boolean(disabledReason)
      table.wholeTableDisabledReason = disabledReason ?? undefined
      table.wholeTablePayload = target
      continue
    }

    if (table && entry.attrs.row && entry.attrs.column) {
      const row = ensureRowDraft(
        table,
        entry.attrs.row,
        parseRowNumber(variable?.path[1] ?? entry.path[1], table.rows.length + 1),
        variable?.hints?.[1] ?? '',
      )
      ensureColumnDraft(
        table,
        entry.attrs.column,
        variable?.name ?? entry.name,
        entry.type,
      )
      row.cells.set(entry.attrs.column, {
        columnId: entry.attrs.column,
        key: `${table.id}:${row.id}:${entry.attrs.column}`,
        value: variable?.value ?? '',
        selectable: true,
        disabled: Boolean(disabledReason),
        disabledReason: disabledReason ?? undefined,
        current: false,
        payload: target,
      })
      continue
    }

    writableNonTable.push({ entry, variable, target })
  }

  const finalized = finalizeTables(drafts, {
    includeDisabledTable: Boolean(disabledReason),
    tableDisabledReason: disabledReason,
    defaultCellDisabledReason: 'Not writable',
  })

  const presentParents = collectPresentParentKeys(
    writableNonTable.flatMap((item) =>
      item.variable
        ? [{ variable: item.variable, rowKey: `write:${item.target.key}` }]
        : [],
    ),
  )

  const nameCounts = new Map<string, number>()
  for (const { variable, entry } of writableNonTable) {
    const { name } = variable
      ? variableRowLabel(variable, presentParents)
      : { name: exprValueDisplayName(entry) }
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }

  const rowValues = new Map<string, WritablePageTarget>()
  const propertyRows: ReferencePickerRow[] = []
  const otherRows: ReferencePickerRow[] = []

  for (const { entry, variable, target } of writableNonTable) {
    const rowKey = `write:${target.key}`
    rowValues.set(rowKey, target)
    const { name: baseName, depth, parentKey, fullName } = variable
      ? variableRowLabel(variable, presentParents)
      : {
          name: exprValueDisplayName(entry),
          depth: 0,
          parentKey: undefined,
          fullName: undefined,
        }
    const needsContext = (nameCounts.get(baseName) ?? 0) > 1
    const displayName =
      needsContext && target.parentPath
        ? `${baseName} (${target.parentPath})`
        : baseName
    const type = variable
      ? variableTypeBadge(variable.handle)
      : compactTypeLabel(dslTypeOfExpressionValue(entry, values))
    const value = variable ? variableRowValue(variable) : ''
    const modeLabel = target.canSet ? 'Write' : 'Add to'
    const row: ReferencePickerRow = {
      key: rowKey,
      type,
      name: displayName,
      value,
      section: rowKey,
      property: null,
      depth: needsContext ? 0 : depth,
      parentKey: needsContext ? undefined : parentKey,
      fullName: needsContext ? undefined : fullName,
      disabled: Boolean(disabledReason) || undefined,
      disabledReason: disabledReason ?? undefined,
      searchText: [
        `${modeLabel} #${target.label}`,
        `#${target.label}`,
        target.parentPath,
        variable ? variableSearchText(variable) : entry.name,
      ]
        .filter(Boolean)
        .join(' '),
    }
    if (variable?.path[0] === 'Properties' || entry.path[0] === 'Properties') {
      propertyRows.push(row)
    } else {
      otherRows.push(row)
    }
  }

  const rows: ReferencePickerRow[] = [
    ...propertyRows,
    ...finalized.tableRows,
    ...otherRows,
  ]

  return {
    rows,
    tables: finalized.tables,
    availableTypes: referencePickerRowTypes(rows),
    rowValues,
    wholeTableValues: finalized.wholeTableValues,
    columnValues: finalized.columnValues,
    rowHeaderValues: finalized.rowHeaderValues,
    cellValues: finalized.cellValues,
    initialMatch: null,
  }
}
