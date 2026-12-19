import { SvelteMap } from 'svelte/reactivity'
import type { TableColumnConfig } from '@/lib/models/types'
import {
  formatSortAnnouncement,
  nextTableSort,
  readTableSort,
  resolveTableSort,
  saveTableSort,
  type TableSortState,
} from './tableSort'

const tableSortRegistry = new SvelteMap<string, TableSortState | null>()

function hydrateTableSort(tableId: string | undefined): TableSortState | null {
  if (!tableId) return null
  const stored = readTableSort(tableId)
  tableSortRegistry.set(tableId, stored)
  return stored
}

export function getTableSort(
  tableId: string | undefined,
): TableSortState | null {
  if (!tableId) return null
  if (tableSortRegistry.has(tableId)) {
    return tableSortRegistry.get(tableId) ?? null
  }
  return readTableSort(tableId)
}

export function isTableSorted(
  tableId: string | undefined,
  columns: readonly TableColumnConfig[],
): boolean {
  return resolveTableSort(getTableSort(tableId), columns) !== null
}

function setTableSort(
  tableId: string | undefined,
  sort: TableSortState | null,
): void {
  if (!tableId) return
  tableSortRegistry.set(tableId, sort)
  saveTableSort(tableId, sort)
}

export function clearTableSortRegistry(): void {
  tableSortRegistry.clear()
}

export function supportsInvokerCommands(): boolean {
  return (
    typeof HTMLButtonElement !== 'undefined' &&
    'commandForElement' in HTMLButtonElement.prototype
  )
}

export function bindTableSortCommand(
  node: HTMLTableElement,
  getHandler: () => ((columnId: string) => void) | undefined,
): { destroy: () => void } {
  const listener = (event: Event) => {
    const commandEvent = event as Event & {
      command?: string
      source?: HTMLElement | null
    }
    if (commandEvent.command !== '--sort') return
    const columnId = commandEvent.source?.dataset.columnSort
    if (!columnId) return
    getHandler()?.(columnId)
  }
  node.addEventListener('command', listener)
  return {
    destroy() {
      node.removeEventListener('command', listener)
    },
  }
}

export class TableSort {
  announcement = $state('')
  #tableId = $state<string | undefined>(undefined)
  #localSort = $state<TableSortState | null>(null)

  constructor(tableId: string | undefined) {
    this.syncTableId(tableId)
  }

  get current(): TableSortState | null {
    if (this.#tableId) return getTableSort(this.#tableId)
    return this.#localSort
  }

  syncTableId(tableId: string | undefined): void {
    if (this.#tableId === tableId) return
    this.#tableId = tableId
    this.#localSort = null
    this.announcement = ''
    if (tableId) hydrateTableSort(tableId)
  }

  toggle(
    columnId: string,
    columns: readonly TableColumnConfig[],
    rowCount: number,
  ): void {
    const active = resolveTableSort(this.current, columns)
    const next = nextTableSort(active, columnId)
    if (this.#tableId) {
      setTableSort(this.#tableId, next)
    } else {
      this.#localSort = next
    }
    const columnName =
      columns.find((column) => column.id === columnId)?.name ?? ''
    this.announcement = formatSortAnnouncement(columnName, next, rowCount)
  }
}
