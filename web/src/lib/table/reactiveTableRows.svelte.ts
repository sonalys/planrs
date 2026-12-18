import type { TableRowKey } from '@/lib/models/ids'
import type {
  TableColumnConfig,
  TableRowConfig,
  TableSectionConfig,
} from '@/lib/models/types'

function sameColumns(
  left: readonly TableColumnConfig[],
  right: readonly TableColumnConfig[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      !a ||
      !b ||
      a.id !== b.id ||
      a.name !== b.name ||
      a.type !== b.type ||
      a.wrap !== b.wrap
    ) {
      return false
    }
  }
  return true
}

export class ReactiveTableRow implements TableRowConfig {
  readonly id: TableRowKey
  readonly rowKey: string
  cells = $state.raw<Record<string, unknown>>({})

  constructor(rowKey: string, row: TableRowConfig) {
    this.rowKey = rowKey
    this.id = row.id
    this.cells = row.cells
  }
}

export class ReactiveTableModel {
  columns = $state.raw<TableColumnConfig[]>([])
  columnsById = $state.raw<ReadonlyMap<string, TableColumnConfig>>(new Map())
  rows = $state.raw<TableRowConfig[]>([])
  stableRows = $state.raw<ReactiveTableRow[]>([])
  readonly config: TableSectionConfig
  readonly #rowPool = new Map<string, ReactiveTableRow>()
  #stableKeys: string[] = []
  readonly #dedupeKeys: boolean

  constructor(initial: TableSectionConfig | null, dedupeKeys: boolean) {
    this.#dedupeKeys = dedupeKeys
    const model = this
    this.config = {
      get columns() {
        return model.columns
      },
      get rows() {
        return model.rows
      },
    }
    if (initial) this.sync(initial)
  }

  sync(next: TableSectionConfig | null): void {
    if (!next) {
      if (this.columns.length > 0) {
        this.columns = []
        this.columnsById = new Map()
      }
      if (this.rows.length > 0) this.rows = []
      if (this.stableRows.length > 0) {
        this.#rowPool.clear()
        this.#stableKeys = []
        this.stableRows = []
      }
      return
    }
    if (!sameColumns(this.columns, next.columns)) {
      this.columns = next.columns
      const map = new Map<string, TableColumnConfig>()
      for (const column of next.columns) map.set(column.id, column)
      this.columnsById = map
    }
    if (this.rows === next.rows) return
    this.rows = next.rows
    this.#syncRows(next.rows)
  }

  #syncRows(rows: TableRowConfig[]): void {
    const seen = this.#dedupeKeys ? new Set<TableRowKey>() : null
    const nextKeys = new Array<string>(rows.length)
    let sameOrder = rows.length === this.#stableKeys.length
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (!row) continue
      let key: string
      if (seen) {
        key = seen.has(row.id) ? `${row.id}#${index}` : row.id
        seen.add(row.id)
      } else {
        key = row.id || String(index)
      }
      nextKeys[index] = key
      if (sameOrder && this.#stableKeys[index] !== key) sameOrder = false
    }
    if (sameOrder) {
      for (let index = 0; index < rows.length; index += 1) {
        const slot = this.stableRows[index]
        const row = rows[index]
        if (slot && row && slot.cells !== row.cells) slot.cells = row.cells
      }
      return
    }
    const nextKeySet = new Set(nextKeys)
    for (const key of this.#rowPool.keys()) {
      if (!nextKeySet.has(key)) this.#rowPool.delete(key)
    }
    const nextStable = new Array<ReactiveTableRow>(rows.length)
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      const key = nextKeys[index]
      if (!row || key === undefined) continue
      let slot = this.#rowPool.get(key)
      if (!slot) {
        slot = new ReactiveTableRow(key, row)
        this.#rowPool.set(key, slot)
      } else if (slot.cells !== row.cells) {
        slot.cells = row.cells
      }
      nextStable[index] = slot
    }
    this.#stableKeys = nextKeys
    this.stableRows = nextStable
  }
}
