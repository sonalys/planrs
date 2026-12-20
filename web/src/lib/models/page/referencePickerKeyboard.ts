import {
  clampTableCellPosition,
  filterReferenceTable,
  initialTableCellPosition,
  stepTableCellNavigation,
  type ReferencePickerPrefixItem,
  type ReferencePickerRow,
  type ReferenceTableCellPosition,
  type ReferenceTableColumn,
  type ReferenceTableOption,
  type ReferenceTableRow,
} from './referencePicker'

export interface SectionTableKeydownState {
  stage: 'section' | 'table'
  sectionQuery: string
  sectionType: string | null
  tableQuery: string
  activeIndex: number
  prefixItems: readonly ReferencePickerPrefixItem[]
  rows: readonly ReferencePickerRow[]
  suffixItems?: readonly ReferencePickerPrefixItem[]
  activeTable: ReferenceTableOption | null
  activeCell: ReferenceTableCellPosition
  allowColumnHeaders?: boolean
  allowRowHeaders?: boolean
  canGoBackFromSection?: boolean
  acceptOnTab?: boolean
}

export interface SectionTableKeydownActions {
  focusSearch: () => boolean
  setSectionQuery: (next: string) => void
  setSectionType: (next: string | null) => void
  setTableQuery: (next: string) => void
  setActiveIndex: (next: number) => void
  setActiveCell: (next: ReferenceTableCellPosition) => void
  openTable: (tableId: string) => void
  selectPrefixItem?: (item: ReferencePickerPrefixItem) => void
  selectRow: (row: ReferencePickerRow) => void
  selectColumn?: (
    column: ReferenceTableColumn,
    table: ReferenceTableOption,
  ) => void
  selectRowHeader?: (
    row: ReferenceTableRow,
    table: ReferenceTableOption,
  ) => void
  selectWholeTable?: (table: ReferenceTableOption) => void
  backFromTable: () => void
  backFromSection?: () => void
  close: (restoreFocus: boolean) => void
}

function isEditableTarget(event: KeyboardEvent): boolean {
  const target = event.composedPath()[0]
  return (
    target instanceof HTMLElement &&
    target.matches(':read-write, select, input[type="range"], [role="slider"]')
  )
}

export function handleReferencePickerSectionKeydown(
  event: KeyboardEvent,
  state: SectionTableKeydownState,
  actions: SectionTableKeydownActions,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false

  if (
    event.key === '/' &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !isEditableTarget(event)
  ) {
    event.preventDefault()
    event.stopPropagation()
    return actions.focusSearch()
  }

  const navOptions = {
    allowColumnHeaders: state.allowColumnHeaders,
    allowRowHeaders: state.allowRowHeaders,
  }

  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (state.stage === 'table') {
      if (state.tableQuery.trim() !== '') {
        actions.setTableQuery('')
        if (state.activeTable) {
          actions.setActiveCell(
            initialTableCellPosition(state.activeTable, navOptions),
          )
        }
      } else {
        actions.backFromTable()
      }
      return true
    }
    if (state.sectionQuery.trim() !== '' || state.sectionType !== null) {
      actions.setSectionQuery('')
      actions.setSectionType(null)
      actions.setActiveIndex(0)
    } else if (state.canGoBackFromSection && actions.backFromSection) {
      actions.backFromSection()
    } else {
      actions.close(true)
    }
    return true
  }

  const isPlainTab =
    Boolean(state.acceptOnTab) &&
    event.key === 'Tab' &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  const isAcceptKey = event.key === 'Enter' || isPlainTab

  if (state.stage === 'table') {
    const rawTable = state.activeTable
    if (!rawTable) return false
    const filtered = filterReferenceTable(rawTable, state.tableQuery)
    if (!event.altKey && !event.ctrlKey && !event.metaKey) {
      const next = stepTableCellNavigation(
        filtered,
        state.activeCell,
        event.key,
        navOptions,
      )
      if (next) {
        event.preventDefault()
        event.stopPropagation()
        actions.setActiveCell(next)
        return true
      }
    }
    if (isAcceptKey) {
      event.preventDefault()
      event.stopPropagation()
      const pos = clampTableCellPosition(filtered, state.activeCell, navOptions)
      if (pos.row === -1 && state.allowColumnHeaders) {
        const column = filtered.columns[pos.col]
        if (column?.selectable && !column.disabled) {
          actions.selectColumn?.(column, rawTable)
        }
        return true
      }
      if (pos.col === -1 && state.allowRowHeaders) {
        const row = filtered.rows[pos.row]
        if (row?.selectable && !row.disabled) {
          actions.selectRowHeader?.(row, rawTable)
        }
        return true
      }
      if (filtered.rows.length > 0 && filtered.columns.length > 0) {
        const row = filtered.rows[pos.row]
        const column = filtered.columns[pos.col]
        const cell =
          row && column
            ? row.cells.find((entry) => entry.columnId === column.id)
            : undefined
        if (
          row &&
          column &&
          cell &&
          cell.selectable !== false &&
          !cell.disabled
        ) {
          actions.selectRow({
            type: 'cell',
            name: `${column.name} #${row.index}`,
            value: cell.value,
            section: cell.key,
            property: null,
            depth: 0,
          })
        }
        return true
      }
      if (
        state.tableQuery.trim() === '' &&
        rawTable.rows.length === 0 &&
        rawTable.wholeTableSelectable &&
        !rawTable.wholeTableDisabled &&
        !(
          state.allowColumnHeaders &&
          filtered.columns.some((column) => column.selectable)
        )
      ) {
        actions.selectWholeTable?.(rawTable)
      }
      return true
    }
    return false
  }

  const suffixItems = state.suffixItems ?? []
  const prefixCount = state.prefixItems.length
  const rowCount = state.rows.length
  const totalCount = prefixCount + rowCount + suffixItems.length

  if (
    event.key === 'ArrowRight' &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !isEditableTarget(event)
  ) {
    const rowIdx = state.activeIndex - prefixCount
    const row = rowIdx >= 0 && rowIdx < rowCount ? state.rows[rowIdx] : null
    if (row?.tableId && !row.disabled) {
      event.preventDefault()
      event.stopPropagation()
      actions.openTable(row.tableId)
      return true
    }
  }

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (totalCount === 0) return false
    event.preventDefault()
    event.stopPropagation()
    const offset = event.key === 'ArrowDown' ? 1 : -1
    actions.setActiveIndex(
      (state.activeIndex + offset + totalCount) % totalCount,
    )
    return true
  }

  if (
    (event.key === 'Home' || event.key === 'End') &&
    (event.ctrlKey || !isEditableTarget(event)) &&
    !event.altKey &&
    !event.metaKey
  ) {
    if (totalCount === 0) return false
    event.preventDefault()
    event.stopPropagation()
    actions.setActiveIndex(event.key === 'Home' ? 0 : totalCount - 1)
    return true
  }

  if (isAcceptKey) {
    if (totalCount === 0) return false
    event.preventDefault()
    event.stopPropagation()
    const idx = Math.max(0, Math.min(state.activeIndex, totalCount - 1))
    if (idx < prefixCount) {
      const item = state.prefixItems[idx]
      if (item && !item.disabled) actions.selectPrefixItem?.(item)
      return true
    }
    if (idx < prefixCount + rowCount) {
      const row = state.rows[idx - prefixCount]
      if (!row || row.disabled) return true
      if (row.tableId) actions.openTable(row.tableId)
      else actions.selectRow(row)
      return true
    }
    const suffixItem = suffixItems[idx - prefixCount - rowCount]
    if (suffixItem && !suffixItem.disabled) {
      actions.selectPrefixItem?.(suffixItem)
    }
    return true
  }

  return false
}
